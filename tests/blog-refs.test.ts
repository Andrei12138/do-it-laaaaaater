import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import { expect, it } from 'vitest'

it('本地迁移回填旧曲目并同步所有媒体来源', () => {
  const db = new DatabaseSync(':memory:')
  const files = readdirSync('migrations').filter(file => /^000[1-7]_.*sql$/.test(file)).sort()
  const migrate = (file: string) => db.exec(readFileSync('migrations/' + file, 'utf8'))
  files.slice(0, -1).forEach(migrate)
  db.exec(`
    INSERT INTO users VALUES ('u','test@example.invalid','',0);
    INSERT INTO blog_music_tracks (id,user_id,title,audio_media_id,created_at) VALUES ('t','u','test','a',1);
    INSERT INTO blog_media (id,user_id,original_name,storage_key,mime_type,size,created_at)
      VALUES ('pic','u','pic','k','image/png',5,1);
  `)
  migrate(files.at(-1)!)
  const mediaLookup = readFileSync('worker/blog.ts', 'utf8').match(/SELECT id, user_id, storage_key, thumb_key, mime_type, thumb_mime_type, paired_media_id,\s+EXISTS[\s\S]*?FROM blog_media WHERE id = \?/)![0]
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + mediaLookup).all('pic')
  expect(plan.some(row => String(row.detail).includes('SEARCH r USING PRIMARY KEY'))).toBe(true)
  expect(plan.some(row => String(row.detail).includes('SCAN'))).toBe(false)
  const lookup = () => db.prepare(mediaLookup).get('pic')?.public_track
  expect(lookup()).toBe(0)
  const refs = () => db.prepare('SELECT source_type,media_id,visibility FROM blog_media_refs ORDER BY source_type, media_id').all()
  expect(refs()).toEqual([{ source_type:'track', media_id:'a', visibility:'public' }])
  db.exec(`
    UPDATE blog_music_tracks SET audio_media_id='b',cover_media_id='pic';
    INSERT INTO blog_posts (id,short_id,user_id,type,visibility,images_json,created_at,updated_at,published_at)
      VALUES ('p','s','u','moment','private','[{"mediaId":"photo"}]',0,0,0);
    INSERT INTO blog_pages (slug,user_id,title,content,updated_at) VALUES ('about','u','about','/api/blog/media/pic',0);
    INSERT INTO blog_catalog_items (id,user_id,section,title,image_media_id,created_at,updated_at)
      VALUES ('e','u','equipment','e','equipment',0,0),('l','u','labs','l','labs',0,0);
    INSERT INTO blog_friends (id,user_id,name,url,avatar_media_id,created_at,updated_at)
      VALUES ('f','u','f','','avatar',0,0);
    INSERT INTO blog_settings (user_id,cover_media_id,updated_at) VALUES ('u','banner',0);
  `)
  expect(lookup()).toBe(1)
  expect(refs().map(row => row.media_id)).toEqual(['equipment','labs','avatar','pic','photo','banner','b','pic'])
  db.exec("UPDATE blog_posts SET visibility='password', images_json='[]', cover_media_id='other'")
  expect(refs()[4]).toEqual({ source_type:'post', media_id:'other', visibility:'password' })
  for (const table of ['music_tracks','posts','pages','catalog_items','friends','settings']) {
    db.exec("DELETE FROM blog_" + table + " WHERE user_id = 'u'")
  }
  expect(lookup()).toBe(0)
  expect(refs()).toEqual([])
  db.close()
})
